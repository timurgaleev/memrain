/**
 * The one place the digest reaches the email transport (core/email/: SMTP
 * settings, sending, the unsubscribe endpoint, pausing after bounces).
 */
export {
  clearEmailBounces, emailTransportConfigured, emailUnsubscribeUrl, recordEmailOutcome, sendDigestEmail,
  type DigestEmail, type EmailSendResult,
} from "../email/index.ts";
