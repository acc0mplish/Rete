FROM node:26-bookworm-slim
USER 0:0
RUN apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 update && echo 'slapd slapd/no_configuration boolean true' | debconf-set-selections && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends slapd ldap-utils openssl ca-certificates && test -x /usr/sbin/slapd && test -x /usr/bin/ldapsearch && test -x /usr/sbin/slapadd && rm -rf /var/lib/apt/lists/*
USER 1000:1000
