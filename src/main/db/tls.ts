/** TLS helpers shared by the database drivers. */

import fs from 'node:fs'
import type { ConnectionConfig } from '@shared/types'

/** The contents of the connection's CA file, or undefined to use the system trust store. */
export function readCaFile(config: ConnectionConfig): string | undefined {
  const file = config.sslCaFile?.trim()
  if (!file) return undefined
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err) {
    throw new Error(`CA certificate file "${file}": ${(err as Error).message}`)
  }
}

/** True when `host` is this machine. Blank counts: the drivers then dial 127.0.0.1. */
export function isLoopbackHost(host: string | undefined): boolean {
  const name = (host ?? '').trim().toLowerCase()
  return name === '' || name === 'localhost' || name === '::1' || /^127(\.\d{1,3}){3}$/.test(name)
}

const UNTRUSTED_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'CERT_UNTRUSTED'
])

/** The same failures by OpenSSL's wording, which hyphenates "self-signed" only in newer versions. */
const UNTRUSTED_MESSAGE =
  /self[- ]signed certificate|unable to get (local )?issuer certificate|unable to verify the first certificate|certificate not trusted/i

/** mysql2 overwrites the OpenSSL code with its own, leaving only the message to go by. */
function isUntrustedCertificate(err: any): boolean {
  if (UNTRUSTED_CODES.has(err.code)) return true
  return err.code === 'HANDSHAKE_SSL_ERROR' && UNTRUSTED_MESSAGE.test(String(err.message))
}

/**
 * A certificate Node does not trust surfaces as a bare OpenSSL message; say what
 * to do about it. MySQL signs its own certificate when it is installed, and
 * managed services (RDS above all) sign with their own CA.
 */
export function explainTlsError(err: any, config: ConnectionConfig): any {
  if (!err || !isUntrustedCertificate(err)) return err
  const caFile =
    config.engine === 'postgres'
      ? "the CA file the server's certificate was signed with"
      : "the server's CA file (ca.pem in the MySQL data folder, if MySQL made its own certificate)"
  const hint = config.sslCaFile?.trim()
    ? `The server's certificate was not signed by any CA in "${config.sslCaFile}". Check it is the right file for this server.`
    : "The server's certificate was not signed by a CA this app trusts. That is normal for a server " +
      'that made its own certificate, and for managed services.\n\n' +
      `To verify it, set "CA Certificate" to ${caFile}, or to your provider's CA bundle (for AWS RDS, ` +
      "Amazon's global-bundle.pem). Or untick \"Verify server certificate\": the connection is still " +
      'encrypted, but nothing checks that it is the right server.'
  err.message = `${err.message}\n\n${hint}`
  if (typeof err.sqlMessage === 'string') err.sqlMessage = err.message
  return err
}
