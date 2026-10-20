#!/bin/sh
set -eu

storage_dir=${STORAGE_DIR:-./storage}
private_dir=${storage_dir%/}/private
signing_dir=$private_dir/pdf-signing
stamp_key_path=$private_dir/report-stamp-hmac.key
mkdir -p -- "$signing_dir"
chmod 700 -- "$private_dir" "$signing_dir"
if ! mkdir -- "$signing_dir/.setup-lock" 2>/dev/null; then
  printf '%s\n' "PDF signing certificate setup is already running or was interrupted." >&2
  exit 1
fi
work_dir=
cleanup() {
  if [ -n "$work_dir" ]; then rm -rf -- "$work_dir"; fi
  rmdir -- "$signing_dir/.setup-lock" 2>/dev/null || true
}
trap cleanup EXIT HUP INT TERM

key_path=$signing_dir/service-key.pem
cert_path=$signing_dir/service-cert.pem
if [ -e "$key_path" ] || [ -e "$cert_path" ] || [ -e "$stamp_key_path" ]; then
  printf '%s\n' "A PDF signing key, certificate or stamp HMAC key already exists; refusing to replace it." >&2
  exit 1
fi
work_dir=$(mktemp -d "$signing_dir/.setup.XXXXXX")
openssl rand -out "$work_dir/report-stamp-hmac.key" 32
cat > "$work_dir/certificate.cnf" <<'EOF'
[ req ]
prompt = no
default_md = sha256
distinguished_name = distinguished_name
x509_extensions = service_certificate

[ distinguished_name ]
C = KZ
O = SAQ QURYLYS
CN = SAQ QURYLYS PDF Signing Authority

[ service_certificate ]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, nonRepudiation
subjectKeyIdentifier = hash
EOF
openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \
  -config "$work_dir/certificate.cnf" \
  -keyout "$work_dir/service-key.pem" -out "$work_dir/service-cert.pem" >/dev/null 2>&1
chmod 600 -- "$work_dir/service-key.pem"
chmod 644 -- "$work_dir/service-cert.pem"
chmod 600 -- "$work_dir/report-stamp-hmac.key"
mv -- "$work_dir/service-key.pem" "$key_path"
mv -- "$work_dir/service-cert.pem" "$cert_path"
mv -- "$work_dir/report-stamp-hmac.key" "$stamp_key_path"
printf 'Created PDF signing certificate and private key in %s\n' "$signing_dir"
printf 'Private key permissions: 0600. Keep this storage persistent; setup refuses to rotate or replace it.\n'
printf 'Stamp HMAC key permissions: 0600. Keep it with the signing certificate in the persistent storage volume.\n'
