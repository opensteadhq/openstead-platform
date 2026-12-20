import HCaptcha from '@hcaptcha/react-hcaptcha'
import { zodResolver } from '@hookform/resolvers/zod'
import { useRef, useState } from 'react'
import { SubmitHandler, useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { Button, DialogFooter, DialogSection, Form, FormControl, FormField, Input } from 'ui'
import { FormItemLayout } from 'ui-patterns/form/FormItemLayout/FormItemLayout'
import * as z from 'zod'

import { InlineLink } from '@/components/ui/InlineLink'
import { useEmailUpdateMutation } from '@/data/profile/profile-update-email-mutation'
import { getErrorMessage } from '@/lib/get-error-message'

export const GitHubChangeEmailAddress = () => {
  return (
    <DialogSection className="flex flex-col gap-y-2">
      <p className="text-sm">
        Email addresses for GitHub identities should be updated through GitHub
      </p>
      <ol className="flex flex-col gap-y-0.5 text-sm ml-4 pl-2 list-decimal text-foreground-light">
        <li>Sign out of Openstead</li>
        <li>
          Change your Primary Email in{' '}
          <InlineLink href="https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-email-preferences/changing-your-primary-email-address">
            GitHub
          </InlineLink>{' '}
          (your primary email)
        </li>
        <li>Sign out of GitHub</li>
        <li>Sign back into GitHub (with the new, desired email set as primary)</li>
        <li>Sign back into Openstead</li>
      </ol>
    </DialogSection>
  )
}

export const SSOChangeEmailAddress = () => {
  return (
    <DialogSection className="flex flex-col gap-y-2">
      <p className="text-sm">
        Email addresses for SSO should be updated through your identity provider
      </p>
      <ol className="flex flex-col gap-y-0.5 text-sm ml-4 pl-2 list-decimal text-foreground-light">
        <li>Contact the owner / admin for your team to change your email</li>
      </ol>
    </DialogSection>
  )
}

export const ChangeEmailAddressForm = ({ onClose }: { onClose: () => void }) => {
  const captchaRef = useRef<HCaptcha>(null)
  const [captchaToken, setCaptchaToken] = useState<string | null>(null)

  const FormSchema = z.object({ email: z.string().trim().email() })
  const form = useForm<z.infer<typeof FormSchema>>({
    mode: 'onBlur',
    reValidateMode: 'onBlur',
    resolver: zodResolver(FormSchema),
    defaultValues: { email: '' },
  })

  const { isSubmitting } = form.formState

  const { mutate: updateEmail, isPending } = useEmailUpdateMutation({
    onSuccess: (_, vars) => {
      toast.success(
        `A confirmation email has been sent to ${vars.email}. Please confirm the change within 10 minutes.`
      )
      onClose()
    },
    onError: (error) => {
      toast.error(`Failed to update email: ${error.message}`)
      setCaptchaToken(null)
      captchaRef.current?.resetCaptcha()
    },
  })

  const isSaving = isPending || isSubmitting

  const onSubmit: SubmitHandler<z.infer<typeof FormSchema>> = async (values) => {
    try {
      let token = captchaToken
      if (!token && process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY) {
        const captchaResponse = await captchaRef.current?.execute({ async: true })
        token = captchaResponse?.response ?? null
      }
      updateEmail({ email: values.email, hcaptchaToken: token ?? null })
    } catch (error) {
      toast.error(`Unable to verify this request: ${getErrorMessage(error)}`)
      setCaptchaToken(null)
      captchaRef.current?.resetCaptcha()
    }
  }

  return (
    <Form {...form}>
      <form id="update-email-form" onSubmit={form.handleSubmit(onSubmit)}>
        {process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY && (
          <div className="self-center">
            <HCaptcha
              ref={captchaRef}
              sitekey={process.env.NEXT_PUBLIC_HCAPTCHA_SITE_KEY!}
              size="invisible"
              onVerify={(token) => setCaptchaToken(token)}
              onExpire={() => setCaptchaToken(null)}
            />
          </div>
        )}

        <DialogSection>
          <FormField
            name="email"
            control={form.control}
            render={({ field }) => (
              <FormItemLayout
                label="Provide a new email address"
                description="A confirmation email will be sent to the provided email address"
              >
                <FormControl>
                  <Input {...field} disabled={isSaving} placeholder="example@email.com" />
                </FormControl>
              </FormItemLayout>
            )}
          />
        </DialogSection>

        <DialogFooter>
          <Button disabled={isSaving} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" loading={isSaving} disabled={isSaving}>
            Confirm
          </Button>
        </DialogFooter>
      </form>
    </Form>
  )
}
