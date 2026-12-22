/**
 * Masters India Customer Portal Credential Linking Adapter (STUB)
 *
 * IMPORTANT:
 * How each customer's government portal (IRP / NIC) API username & password
 * are linked to Masters India is NOT YET CONFIRMED by Masters India.
 * Per architecture decision, this remains an isolated stub and MUST NOT
 * invent unconfirmed endpoints or request headers.
 */

async function verifyPortalCredentialsStub({
  userId,
  gstin,
  environment,
  portalType,
  apiUsername,
  apiPassword
}) {
  const hasUsername = Boolean(apiUsername && String(apiUsername).trim());
  const hasPassword = Boolean(apiPassword && String(apiPassword).trim());

  if (!hasUsername || !hasPassword) {
    return {
      linked: false,
      mode: 'stub',
      portalType,
      gstin,
      environment,
      userId,
      configured: false,
      message: `${portalType} API username and password are not configured yet.`
    };
  }

  return {
    linked: false,
    mode: 'stub',
    portalType,
    gstin,
    environment,
    userId,
    configured: true,
    note: 'Customer portal API credential linking to Masters India is pending confirmation from Masters India; server-level token-auth and GSTIN lookup verified.'
  };
}

module.exports = {
  verifyPortalCredentialsStub
};
