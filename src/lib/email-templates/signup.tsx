import * as React from 'react'
import { isValidOtp } from '../auth/signup-flow'

import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Html,
  Preview,
  Text,
} from '@react-email/components'

interface SignupEmailProps {
  siteName: string
  siteUrl: string
  recipient: string
  confirmationUrl: string
  /** The one-time code Supabase generated for this email (shown so the app can confirm in-place). */
  token?: string;
}

export const SignupEmail = ({
  siteName,
  confirmationUrl,
  token: rawToken,
}: SignupEmailProps) => {
  // A link-style token cannot be entered in the sign-up code field.
  const token = typeof rawToken === 'string' && isValidOtp(rawToken) ? rawToken : null
  return (
    <Html lang="en" dir="ltr">
      <Head />
      <Preview>Verify your email to finish creating your {siteName} account</Preview>
      <Body style={main}>
        <Container style={container}>
          <Heading style={h1}>Verify your email for {siteName}</Heading>
          {token ? (
            <>
              <Text style={text}>
                Enter this code on the {siteName} sign-up screen:
              </Text>
              <Text style={code}>{token}</Text>
              <Text style={text}>Keep this code private. You can also verify in your browser.</Text>
            </>
          ) : (
            <Text style={text}>Use the button below to finish creating your account.</Text>
          )}
          <Button style={button} href={confirmationUrl}>
            Verify Email
          </Button>
          <Text style={footer}>
            If you didn't create an account, you can safely ignore this email.
          </Text>
        </Container>
      </Body>
    </Html>
  )
}

export default SignupEmail

const main = { backgroundColor: '#ffffff', fontFamily: 'Arial, sans-serif' }
const container = { padding: '20px 25px' }
const h1 = {
  fontSize: '22px',
  fontWeight: 'bold' as const,
  color: '#000000',
  margin: '0 0 20px',
}
const text = {
  fontSize: '14px',
  color: '#55575d',
  lineHeight: '1.5',
  margin: '0 0 25px',
}
const button = {
  backgroundColor: '#000000',
  color: '#ffffff',
  fontSize: '14px',
  borderRadius: '8px',
  padding: '12px 20px',
  textDecoration: 'none',
}
const code = {
  fontSize: "26px",
  fontWeight: "bold" as const,
  letterSpacing: "6px",
  color: "#000000",
  margin: "0 0 25px",
};
const footer = { fontSize: '12px', color: '#999999', margin: '30px 0 0' }
