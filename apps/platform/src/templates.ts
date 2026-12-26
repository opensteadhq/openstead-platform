import { Hono } from 'hono'

const emailTemplates: Record<string, string> = {
  invite: `<h2>You've been invited on Openstead</h2>

<p>You've been invited to create an Openstead account. Follow the link below to accept.</p>
<p><a href="{{ .ConfirmationURL }}">Accept invitation</a></p>`,

  confirmation: `<h2>Confirm your email address on Openstead</h2>

<p>Follow the link below to confirm this email address and finish signing up.</p>
<p><a href="{{ .ConfirmationURL }}">Confirm email address</a></p>`,

  recovery: `<h2>Reset your password on Openstead</h2>

<p>We received a request to reset your password. Follow the link below to choose a new one.</p>
<p>Enter this code in Openstead to continue:</p>
<p><strong>{{ .Token }}</strong></p>
<p><a href="{{ .ConfirmationURL }}">Reset password</a></p>
<p>If you didn't request this, you can safely ignore this email.</p>`,

  magic_link: `<h2>Your sign-in link on Openstead</h2>

<p>Follow the link below to sign in. This link expires shortly and can only be used once.</p>
<p><a href="{{ .ConfirmationURL }}">Sign in</a></p>`,

  email_change: `<h2>Confirm your new email address on Openstead</h2>

<p>Follow the link below to confirm {{ .NewEmail }} as your new email address.</p>
<p><a href="{{ .ConfirmationURL }}">Confirm new email address</a></p>
<p>If you didn't request this change, you can safely ignore this email.</p>`,

  reauthentication: `<h2>Your verification code on Openstead</h2>

<p>Use the code below to verify your identity. It expires shortly.</p>
<p>{{ .Token }}</p>`,

  password_changed_notification: `<h2>Your password was changed on Openstead</h2>

<p>The password for your Openstead account was recently changed.</p>
<p>If you didn't make this change, reset your password and contact support immediately.</p>`,

  email_changed_notification: `<h2>Your email address was changed on Openstead</h2>

<p>The email address for your Openstead account was changed from {{ .OldEmail }} to {{ .Email }}.</p>
<p>If you didn't make this change, contact support immediately.</p>`,

  phone_changed_notification: `<h2>Your phone number was changed on Openstead</h2>

<p>The phone number for your Openstead account was changed from {{ .OldPhone }} to {{ .Phone }}.</p>
<p>If you didn't make this change, contact support immediately.</p>`,

  identity_linked_notification: `<h2>A new sign-in method was linked on Openstead</h2>

<p>Your {{ .Provider }} account was linked as a new sign-in method for {{ .Email }}.</p>
<p>If you didn't make this change, contact support immediately.</p>`,

  identity_unlinked_notification: `<h2>A sign-in method was removed on Openstead</h2>

<p>Your {{ .Provider }} account was removed as a sign-in method for {{ .Email }}.</p>
<p>If you didn't make this change, contact support immediately.</p>`,

  mfa_factor_enrolled_notification: `<h2>A new verification method was added on Openstead</h2>

<p>Sign-in verification method {{ .FactorType }} was added to your Openstead account.</p>
<p>If you didn't make this change, contact support immediately.</p>`,

  mfa_factor_unenrolled_notification: `<h2>A verification method was removed on Openstead</h2>

<p>Sign-in verification method {{ .FactorType }} was removed from your Openstead account.</p>
<p>If you didn't make this change, contact support immediately.</p>`,
}

export const templates = new Hono()

// Auth renders the Go template variables after retrieving each template.
for (const [name, html] of Object.entries(emailTemplates)) {
  templates.get('/' + name.replaceAll('_', '-'), (c) => c.html(html))
}
