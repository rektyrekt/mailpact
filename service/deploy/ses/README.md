# Custom domains on CarrierBots (Amazon SES)

Customers can give their agents addresses on a domain they own, like
`agent@theircompany.com`. Cloudflare, where CarrierBots runs, only sends and
receives mail for domains inside our own Cloudflare account, so customer
domains use **Amazon SES** instead. Mail for `@carrierbots.com` is unchanged.

## How it works

```
Sending:   agent -> CarrierBots (signs with the domain's DKIM key) -> Amazon SES -> recipient
Receiving: sender -> Amazon SES (the domain's MX) -> private S3 bucket
           -> SNS "new mail" call to api.carrierbots.com/v0/inbound/ses
           -> CarrierBots fetches it from the bucket, delivers it, deletes it
```

- The customer adds the same records as before, except the **MX** points at
  `inbound-smtp.us-east-1.amazonaws.com` (and SPF says `include:amazonses.com`).
- Only after their DNS proves they own the domain does CarrierBots register it
  with SES, using the domain's own DKIM key ("bring your own DKIM"), so the
  DKIM record they already added is the one SES checks.
- A received message is only ever read from **our** bucket with **our** key.
  A forged "new mail" call can only name a message that isn't there.
- Disclosure headers (Agent-Of) are added exactly as for `@carrierbots.com`.

## Cost

SES: $0.10 per 1,000 messages sent; $0.10 per 1,000 received plus $0.09 per
1,000 pieces of 256 KB. A new AWS account on the Free plan gets $200 of credit
for 6 months and cannot be charged. After that the account must move to the
Paid plan; at our size that is cents a month. The setup adds a $1/month AWS
budget alert to the operator's email. All of the service's caps (per inbox,
per account, service-wide daily and 30-day) apply to SES mail too.

## Setting it up

1. **Sign up for AWS** (a person has to do this): https://signin.aws.amazon.com/signup?request_type=register,
   Free plan.
2. **One line in AWS CloudShell** (the `>_` icon at the top of the AWS console):

   ```
   curl -fsSL https://raw.githubusercontent.com/rektyrekt/mailpact/main/service/deploy/ses/bootstrap.sh | bash
   ```

   It lets this repository's GitHub Actions (main branch only) sign in to AWS
   with short-lived tokens, creates the limited `carrierbots-worker` user, and
   prints the account number.
3. Save that number as the repository **variable** `AWS_ACCOUNT_ID`.
4. Run the **Set up custom domains (Amazon SES)** workflow with `setup`. It
   creates the bucket, topic and receiving rule, gives the Worker a fresh
   limited AWS key (as Cloudflare secrets, never printed), turns on bounce and
   complaint protection, sets the spending alert, links SNS to the Worker, and
   asks Amazon to let us send to anyone ("production access", usually about a day).
   Run it again with `status` any time.
5. **Test with real mail.** While `MPS_CUSTOM_DOMAINS_TESTING=operator` is set
   in `deploy/free/wrangler.jsonc`, only the operator's own account can add a
   domain. Once a real domain sends and receives, remove that line and deploy:
   custom domains are then open to everyone.

Rotating the Worker's AWS key: run the workflow with `setup` again.

## Limits to know

- Received messages over the service's size limit (256 KB) are dropped.
- Mail to an address that doesn't exist on a custom domain is dropped
  (SES has already accepted it, so the sender gets no bounce).
- Until Amazon approves production access, SES only sends to addresses
  verified in SES, so outside sending from custom domains is refused.
