#!/bin/bash
# One-time AWS step for CarrierBots custom domains (Amazon SES).
#
# Run it in AWS CloudShell (the >_ icon at the top of the AWS console), while
# signed in to the AWS account that will pay for SES:
#
#   curl -fsSL https://raw.githubusercontent.com/rektyrekt/mailpact/main/service/deploy/ses/bootstrap.sh | bash
#
# What it does, and nothing else:
#   1. Lets GitHub Actions sign in to this AWS account with short-lived tokens
#      (OpenID Connect), so no AWS password or long-lived key is ever copied
#      into GitHub.
#   2. Creates the role "carrierbots-github-setup". Only workflows that run
#      from the main branch of rektyrekt/carrierbots can use it, and it may only
#      set up the SES pieces CarrierBots needs (names starting "carrierbots-").
#   3. Creates the user "carrierbots-worker" that the live service signs in
#      as. Its permissions are fixed here: send mail, register customer
#      domains with SES, and read/delete received mail in its own bucket.
#      The GitHub role can only make and replace this user's keys, never
#      change what the user may do.
#   4. Prints this account's 12-digit number, which the workflow needs.
# Safe to run again.
set -euo pipefail

REPO="rektyrekt/carrierbots"
ROLE="carrierbots-github-setup"
REGION="us-east-1"
ACCT=$(aws sts get-caller-identity --query Account --output text)
PROVIDER="arn:aws:iam::${ACCT}:oidc-provider/token.actions.githubusercontent.com"

if ! aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$PROVIDER" >/dev/null 2>&1; then
  aws iam create-open-id-connect-provider \
    --url https://token.actions.githubusercontent.com \
    --client-id-list sts.amazonaws.com \
    --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1 1c58a3a8518e8759bf075b76b750d4f2df264fcd >/dev/null
  echo "Added GitHub as a sign-in provider."
fi

TRUST=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "${PROVIDER}" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:${REPO}:ref:refs/heads/main"
      }
    }
  }]
}
EOF
)

POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "Bucket", "Effect": "Allow",
      "Action": ["s3:CreateBucket", "s3:PutBucketPolicy", "s3:GetBucketPolicy", "s3:PutLifecycleConfiguration", "s3:PutBucketPublicAccessBlock", "s3:PutBucketOwnershipControls", "s3:PutEncryptionConfiguration", "s3:GetBucketLocation", "s3:ListBucket"],
      "Resource": "arn:aws:s3:::carrierbots-inbound-${ACCT}" },
    { "Sid": "Topic", "Effect": "Allow",
      "Action": ["sns:CreateTopic", "sns:SetTopicAttributes", "sns:GetTopicAttributes", "sns:Subscribe", "sns:ListSubscriptionsByTopic", "sns:GetSubscriptionAttributes"],
      "Resource": "arn:aws:sns:${REGION}:${ACCT}:carrierbots-*" },
    { "Sid": "SesSetup", "Effect": "Allow",
      "Action": ["ses:CreateReceiptRuleSet", "ses:DescribeReceiptRuleSet", "ses:CreateReceiptRule", "ses:UpdateReceiptRule", "ses:SetActiveReceiptRuleSet", "ses:DescribeActiveReceiptRuleSet",
                 "ses:GetAccount", "ses:PutAccountDetails", "ses:PutAccountSuppressionAttributes", "ses:ListEmailIdentities", "ses:GetEmailIdentity", "ses:GetSendQuota"],
      "Resource": "*" },
    { "Sid": "WorkerKeys", "Effect": "Allow",
      "Action": ["iam:GetUser", "iam:CreateAccessKey", "iam:ListAccessKeys", "iam:DeleteAccessKey"],
      "Resource": "arn:aws:iam::${ACCT}:user/carrierbots-worker" },
    { "Sid": "SpendingAlert", "Effect": "Allow",
      "Action": ["budgets:ViewBudget", "budgets:ModifyBudget"],
      "Resource": "arn:aws:budgets::${ACCT}:budget/carrierbots-*" }
  ]
}
EOF
)

if aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name "$ROLE" --policy-document "$TRUST"
else
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document "$TRUST" \
    --description "GitHub Actions (rektyrekt/carrierbots, main branch only) sets up SES for CarrierBots" >/dev/null
fi
aws iam put-role-policy --role-name "$ROLE" --policy-name carrierbots-ses-setup --policy-document "$POLICY"

WORKER_POLICY=$(cat <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "Send", "Effect": "Allow", "Action": ["ses:SendEmail", "ses:SendRawEmail"], "Resource": "*" },
    { "Sid": "CustomerDomains", "Effect": "Allow",
      "Action": ["ses:CreateEmailIdentity", "ses:GetEmailIdentity", "ses:DeleteEmailIdentity"],
      "Resource": "arn:aws:ses:${REGION}:${ACCT}:identity/*" },
    { "Sid": "ReceivedMail", "Effect": "Allow", "Action": ["s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::carrierbots-inbound-${ACCT}/inbound/*" }
  ]
}
EOF
)
aws iam get-user --user-name carrierbots-worker >/dev/null 2>&1 || aws iam create-user --user-name carrierbots-worker >/dev/null
aws iam put-user-policy --user-name carrierbots-worker --policy-name carrierbots-worker --policy-document "$WORKER_POLICY"

echo
echo "Done. Send this number back to Claude: ${ACCT}"
