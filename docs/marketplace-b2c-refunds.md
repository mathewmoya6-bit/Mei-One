# MEI One marketplace B2C refunds

## Safety state

Live B2C disbursements are disabled by default. Do not enable them until Safaricom confirms that the production Daraja application and the shortcode have B2C permissions and the production initiator credentials are verified.

## Supabase Edge Function secrets

Keep all values in Supabase Edge Function Secrets. Never commit them or put them in browser code.

Required for the B2C initiation action:

- `MPESA_ENVIRONMENT=production`
- Existing `MPESA_CONSUMER_KEY` and `MPESA_CONSUMER_SECRET` for the Daraja application (the app must have B2C enabled).
- `MPESA_B2C_SHORTCODE`: the B2C-enabled production shortcode, confirmed by Safaricom. Do not assume it is the STK PayBill.
- `MPESA_B2C_INITIATOR_NAME`: production API operator username.
- `MPESA_B2C_SECURITY_CREDENTIAL`: Base64-encrypted initiator credential generated with Safaricom's production certificate. Store only the encrypted value; do not store the plaintext initiator password.
- `MPESA_B2C_COMMAND_ID=BusinessPayment` unless Safaricom specifies another approved command.
- `MPESA_B2C_CALLBACK_TOKEN`: a randomly generated secret of at least 32 characters, used to authenticate Safaricom callbacks through an unguessable query token.
- `MPESA_B2C_ENABLED=false`
- `MPESA_B2C_ACCOUNT_CONFIRMED=false`

The two enablement flags must remain false until Safaricom's written confirmation of production B2C access, shortcode, API product entitlement, and operator setup has been checked. Only then may an authorized operator change both flags to true.

## Callback URLs

Register/configure these exact public HTTPS URLs in the Daraja B2C application if Safaricom requires callback registration:

- ResultURL: `https://tsvejnzxrxrrecgquxbq.supabase.co/functions/v1/marketplace-b2c-refund-result?token=<MPESA_B2C_CALLBACK_TOKEN>`
- QueueTimeOutURL: `https://tsvejnzxrxrrecgquxbq.supabase.co/functions/v1/marketplace-b2c-refund-timeout?token=<MPESA_B2C_CALLBACK_TOKEN>`

The callbacks accept Safaricom POST payloads without Supabase JWT but require the high-entropy callback token in the URL. They then correlate by the generated OriginatorConversationID and are idempotent. A timeout is recorded as `timeout_unknown`; it does not mark the payment refunded and must be reconciled before any retry.

## Refund rules

1. When a supplier dispatch changes to `rejected`, a database trigger automatically queues one refund request if the order is paid in KES and the original M-Pesa payment amount and phone are valid.
2. The queued request uses the original M-Pesa payer number and full paid amount in KES. If payment details do not match, the dispatch is flagged for manual review instead of creating a payout request.
3. One refund request is allowed per payment.
4. The request is stored as `pending`. No Safaricom call occurs while either live-enable flag is false. After Safaricom production approval, an authorized administrator explicitly initiates the queued refund.
5. Only a successful, matching B2C ResultURL callback updates the payment, checkout, and order to `refunded`.
6. Failed, mismatched, or ambiguous outcomes never mark a payment refunded. They remain failed or require manual review.

## Endpoints

- Admin request/initiate: `POST /functions/v1/marketplace-b2c-refund` with a valid administrator JWT.
  - Request: `{"action":"request","order_id":"<uuid>","reason":"Supplier rejected the order"}`
  - Initiate: `{"action":"initiate","refund_id":"<uuid>"}` (blocked while disabled).
- Safaricom result callback: `POST /functions/v1/marketplace-b2c-refund-result`
- Safaricom timeout callback: `POST /functions/v1/marketplace-b2c-refund-timeout`

No live refund should be tested until the account and credentials are confirmed by Safaricom.
