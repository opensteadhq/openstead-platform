import { Hono } from 'hono'

export const templates = new Hono()
// Auth renders these Go template variables after retrieving the template.
templates.get('/recovery', (c) =>
  c.html(`<h2>Reset your Openstead password</h2>
<p>Enter this code in Openstead to continue:</p><p><strong>{{ .Token }}</strong></p>
<p>Alternatively, follow this link:</p><p><a href="{{ .ConfirmationURL }}">Reset password</a></p>
<p>If you did not request this email, you can ignore it.</p>`)
)
