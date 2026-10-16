import { createHash } from "node:crypto";
import type { ConnectionOptions } from "node:tls";

const CSV_URL = `https://magda-minio-web.data.gov.kz/magda-datasets/miir_kazreestr_du_objects/${encodeURIComponent("Объекты с долевым участием в жилищном строительстве.csv")}`;
const HOST = "magda-minio-web.data.gov.kz";
// Observed directly with SNI on 2026-10-16 at public DNS address 195.12.123.247.
// Self-signed leaf, SAN ingress.local; valid 2026-08-27 through 2027-08-27.
// This is an exact source anchor, not trust in Kubernetes/Acme certificates generally.
const CERTIFICATE_SHA256 = "356b09124aeec045c045127d4ae2883f47b645578daa041cb97072e86973dcce";
const CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIDcDCCAligAwIBAgIRAN9/p/IxFjHJA5yKz6y9vOQwDQYJKoZIhvcNAQELBQAw
SzEQMA4GA1UEChMHQWNtZSBDbzE3MDUGA1UEAxMuS3ViZXJuZXRlcyBJbmdyZXNz
IENvbnRyb2xsZXIgRmFrZSBDZXJ0aWZpY2F0ZTAeFw0yNjA4MjcxODEwMjZaFw0y
NzA4MjcxODEwMjZaMEsxEDAOBgNVBAoTB0FjbWUgQ28xNzA1BgNVBAMTLkt1YmVy
bmV0ZXMgSW5ncmVzcyBDb250cm9sbGVyIEZha2UgQ2VydGlmaWNhdGUwggEiMA0G
CSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDeObiBcyohKcyUZlNpqRuZrY0SNwBO
2eWCrw5By0vU6vSElbk3lUozQbnIDAORIWmJOAD4xU6buZ/cCNc13NU7tuk8+282
6klb1NeOJYnXK7/NTi4y5TjoYBqQrFr7HeXpy6YJ8NLxa+ml9yvtEu3VCqrTBlpp
zRiHlbmKC4TehnVwWDOyrJRtUA2c81JSvj08V5umAV1OEOuW6sdY6vtAKtSRWFil
KpfpVCD133FBDsnKZb9iNUbF6ny513Lb1R63FNRZBwm3VnaHlHo/Ckoo83rCQPb4
k8Zw9cTKMNCKB4QvsNYeVfFEcX6OTMiZfYUE2svQb1M14ZraWSpF11E5AgMBAAGj
TzBNMA4GA1UdDwEB/wQEAwIFoDATBgNVHSUEDDAKBggrBgEFBQcDATAMBgNVHRMB
Af8EAjAAMBgGA1UdEQQRMA+CDWluZ3Jlc3MubG9jYWwwDQYJKoZIhvcNAQELBQAD
ggEBAFokgvb/zpUr1/shyo9rfSvcFt1z9bo7ckZQGfr9EoIpFQ58/QAcJcw6Xs2J
W+GQfzcPkZZHjMxmyTX0+sR7GQ7dFmEKsDcmwuPpx30Ut+yL9sJXLBx2XKmbpT4u
yozRzS1NhNzmiJurGe/0U60dxDhWq8kGvL3ONS0B6KMPzEcJ5cejM83W9Mg2WCv+
SEYecHNasiYoPlaCUOUG+fbRrz8Gw91wex6mqtYRWuq/LtWA+9r0rbTkazAIVtrz
S3vjZCwswZLyWP699MNtZXRZK5lhea6BIzJPbjEL0QjLGHTob11R2c6xQbQhrsSO
fnFDvqaIVcdzovBaSWiFTB5FdT8=
-----END CERTIFICATE-----
`;

/** Only a direct GET of the official CSV may use this exact, non-renewing certificate pin. */
export function kazreestrTlsOptions(url: URL, method: string): ConnectionOptions | undefined {
  if (method !== "GET" || url.href !== CSV_URL) return undefined;
  return {
    ca: CERTIFICATE,
    rejectUnauthorized: true,
    // OpenSSL still validates the chain, signature and dates against the exact leaf above.
    // Its known hostname defect is accepted only together with the exact DER fingerprint.
    checkServerIdentity(host, certificate) {
      if (host !== HOST || !certificate.raw || createHash("sha256").update(certificate.raw).digest("hex") !== CERTIFICATE_SHA256) {
        return new Error("Kazreestr CSV TLS certificate does not match the source-bound SHA-256 pin");
      }
      return undefined;
    },
  };
}
