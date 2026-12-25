#!/usr/bin/env bash
# Regenerates the TLS fixtures used by the certificate tests and the certificates demo.
# Node cannot create X.509 certificates, so these were made once with the openssl CLI (3.4+ for
# -not_before/-not_after) and committed. Every key here is a throwaway test key for the fake
# "Opsvorn Test PKI"; nothing is trusted outside the tests.
#
#   bash apps/server/test/fixtures/certs/generate.sh
set -euo pipefail
cd "$(dirname "$0")"
W=work
rm -rf "$W"
mkdir "$W"

key_rsa() { openssl genpkey -quiet -algorithm RSA -pkeyopt "rsa_keygen_bits:$2" -out "$1"; }
key_ec() { openssl genpkey -quiet -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1"; }

cat > "$W/ca.ext" <<'EOF'
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign,digitalSignature
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
EOF

leaf_ext() {
  # $1 file, $2 subjectAltName, $3 issuing CA name (for the AIA URL)
  cat > "$1" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=$2
authorityInfoAccess=OCSP;URI:http://ocsp.opsvorn.test,caIssuers;URI:http://pki.opsvorn.test/$3.crt
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
EOF
}

# Root CA (30 years).
key_rsa root.key.pem 2048
openssl req -x509 -new -key root.key.pem -sha256 -set_serial 1 \
  -subj "/C=US/O=Opsvorn Test PKI/CN=Opsvorn Test Root CA" \
  -not_before 20240101000000Z -not_after 20540101000000Z \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -addext "subjectKeyIdentifier=hash" -out root.pem

# Two issuing CAs under the root (A is the usual one, B is "another CA" for issuer changes).
intermediate() {
  # $1 name, $2 subject, $3 serial
  key_rsa "$1.key.pem" 2048
  openssl req -new -key "$1.key.pem" -subj "$2" -out "$W/$1.csr"
  openssl x509 -req -in "$W/$1.csr" -CA root.pem -CAkey root.key.pem -set_serial "$3" -sha256 \
    -not_before 20240101000000Z -not_after 20500101000000Z -extfile "$W/ca.ext" -out "$1.pem" 2>/dev/null
}
intermediate issuing-a "/C=US/O=Opsvorn Test PKI/CN=Opsvorn Test Issuing CA A" 0x0A01
intermediate issuing-b "/C=US/O=Other Test Trust Services/CN=Other Test Issuing CA B" 0x0B01

leaf() {
  # $1 name, $2 key type (ec|rsa1024|rsa2048), $3 subject, $4 SANs, $5 issuer, $6 serial, $7 not before, $8 not after, $9 digest
  case "$2" in
    ec) key_ec "$1.key.pem" ;;
    rsa1024) key_rsa "$1.key.pem" 1024 ;;
    rsa2048) key_rsa "$1.key.pem" 2048 ;;
  esac
  leaf_ext "$W/$1.ext" "$4" "$5"
  openssl req -new -key "$1.key.pem" -subj "$3" -out "$W/$1.csr"
  openssl x509 -req -in "$W/$1.csr" -CA "$5.pem" -CAkey "$5.key.pem" -set_serial "$6" "-$9" \
    -not_before "$7" -not_after "$8" -extfile "$W/$1.ext" -out "$1.pem" 2>/dev/null
}

SANS="DNS:shop.acme.test,DNS:*.acme.test,DNS:localhost,IP:127.0.0.1"
leaf leaf ec "/C=US/O=Acme Test/CN=shop.acme.test" "$SANS" issuing-a 0x1001 20250101000000Z 20450101000000Z sha256
leaf leaf-renewed ec "/C=US/O=Acme Test/CN=shop.acme.test" "$SANS" issuing-a 0x1002 20250601000000Z 20460601000000Z sha256
leaf leaf-issuer-b ec "/C=US/O=Acme Test/CN=shop.acme.test" "$SANS" issuing-b 0x2001 20250101000000Z 20450101000000Z sha256
leaf leaf-expired rsa2048 "/C=US/O=Acme Test/CN=old.acme.test" "DNS:old.acme.test,DNS:localhost,IP:127.0.0.1" issuing-a 0x1003 20190101000000Z 20200101000000Z sha256
leaf leaf-weak rsa1024 "/C=US/O=Acme Test/CN=legacy.acme.test" "DNS:legacy.acme.test,DNS:localhost,IP:127.0.0.1" issuing-a 0x1004 20250101000000Z 20450101000000Z sha1
leaf leaf-wrong-host ec "/C=US/O=Other Test/CN=intranet.other.test" "DNS:intranet.other.test" issuing-a 0x1005 20250101000000Z 20450101000000Z sha256
leaf leaf-revoked ec "/C=US/O=Acme Test/CN=revoked.acme.test" "DNS:revoked.acme.test,DNS:localhost,IP:127.0.0.1" issuing-a 0x1006 20250101000000Z 20450101000000Z sha256

# Self-signed leaf.
key_ec leaf-self-signed.key.pem
openssl req -x509 -new -key leaf-self-signed.key.pem -sha256 -set_serial 0x5E1F \
  -subj "/O=Acme Test/CN=self.acme.test" -not_before 20250101000000Z -not_after 20450101000000Z \
  -addext "subjectAltName=DNS:self.acme.test,DNS:localhost,IP:127.0.0.1" \
  -addext "basicConstraints=critical,CA:FALSE" -out leaf-self-signed.pem

# Stapled OCSP responses from issuing CA A: "good" for leaf, "revoked" for leaf-revoked.
printf 'V\t450101000000Z\t\t1001\tunknown\t/C=US/O=Acme Test/CN=shop.acme.test\n' > "$W/index.txt"
printf 'R\t450101000000Z\t250601000000Z,keyCompromise\t1006\tunknown\t/C=US/O=Acme Test/CN=revoked.acme.test\n' >> "$W/index.txt"
ocsp() {
  # $1 leaf name, $2 output
  openssl ocsp -issuer issuing-a.pem -cert "$1.pem" -no_nonce -reqout "$W/$1.req" >/dev/null
  openssl ocsp -index "$W/index.txt" -rsigner issuing-a.pem -rkey issuing-a.key.pem -CA issuing-a.pem \
    -reqin "$W/$1.req" -respout "$2" -ndays 7300 >/dev/null 2>&1
}
ocsp leaf ocsp-good.der
ocsp leaf-revoked ocsp-revoked.der

rm -rf "$W" root.srl issuing-a.srl issuing-b.srl
echo "fixtures written to $(pwd)"
