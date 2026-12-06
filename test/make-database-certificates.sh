#!/bin/sh
set -eu
umask 077
cd "$1"
cat > fixture.conf <<'CONF'
[req]
distinguished_name = dn
[dn]
[issuer]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost,IP:127.0.0.1
CONF
openssl req -new -x509 -newkey rsa:2048 -sha256 -nodes -days 2 -subj /CN=Chedda-Test-Root \
  -config fixture.conf -extensions issuer -keyout ca.key -out ca.crt
openssl req -new -newkey rsa:2048 -sha256 -nodes -subj /CN=localhost \
  -config fixture.conf -keyout server.key -out server.csr
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -sha256 \
  -extfile fixture.conf -extensions server -out server.crt
