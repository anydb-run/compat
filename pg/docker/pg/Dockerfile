# Official PostgreSQL 19 reference image with anydb_pgext preinstalled.
#
# The build context is this directory (see docker-compose.yml); the anydb
# workspace is supplied via the named BuildKit context `source`.
# Dockerfile.dockerignore keeps the rest of this directory out.
FROM postgres:19

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG APT_MIRROR
ARG RUSTUP_DIST_SERVER
ARG RUSTUP_UPDATE_ROOT
ARG RUSTUP_INIT_URL
ARG CARGO_SOURCE_MIRROR
# cargo-pgrx must match the pgrx crate version used by pgext/Cargo.toml.
ARG PGRX_VERSION
# Set to 0 to skip the Rust toolchain for a lean stock PostgreSQL image.
ARG ANYDB_PGEXT_BUILD

ENV DEBIAN_FRONTEND=noninteractive \
  RUSTUP_DIST_SERVER=${RUSTUP_DIST_SERVER} \
  RUSTUP_UPDATE_ROOT=${RUSTUP_UPDATE_ROOT} \
  CARGO_REGISTRIES_CRATES_IO_PROTOCOL=sparse \
  CARGO_HTTP_MULTIPLEXING=false \
  ANYDB_PGEXT_DIR=/opt/anydb/plugin/pgext \
  PATH=/root/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/19/bin

# Switch Debian archives to a fast mirror while leaving apt.postgresql.org
# untouched so postgresql-server-dev-19 still resolves.
RUN if [ -n "$APT_MIRROR" ]; then \
    for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list; do \
      if [ -f "$f" ]; then sed -i "s|deb.debian.org|$APT_MIRROR|g" "$f"; fi; \
    done; \
  fi \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    clang \
    curl \
    libclang-dev \
    pkg-config \
    postgresql-server-dev-19 \
  && rm -rf /var/lib/apt/lists/*

RUN if [ "$ANYDB_PGEXT_BUILD" = "1" ]; then \
    curl --proto '=https' --tlsv1.2 -sSf "$RUSTUP_INIT_URL" \
      | sh -s -- -y --profile minimal --default-toolchain nightly \
    && . "$HOME/.cargo/env" \
    && rustup component add rust-src --toolchain nightly \
    && if [ -n "$CARGO_SOURCE_MIRROR" ]; then \
      printf '[source.crates-io]\nreplace-with = "mirror"\n\n[source.mirror]\nregistry = "%s"\n' \
        "$CARGO_SOURCE_MIRROR" > "$HOME/.cargo/config.toml"; \
    fi \
    && cargo install cargo-pgrx --version "$PGRX_VERSION" --locked; \
  fi

COPY install-pgext.sh /usr/local/bin/install-pgext
COPY --from=source Cargo.toml /opt/anydb/Cargo.toml
COPY --from=source type/Cargo.toml /opt/anydb/type/Cargo.toml
COPY --from=source type/core/int/ /opt/anydb/type/core/int/
COPY --from=source spi/hash/ /opt/anydb/spi/hash/
COPY --from=source alg/struct/Cargo.toml /opt/anydb/alg/struct/Cargo.toml
COPY --from=source alg/struct/vec_dist/ /opt/anydb/alg/struct/vec_dist/
COPY --from=source alg/hash/Cargo.toml /opt/anydb/alg/hash/Cargo.toml
COPY --from=source alg/hash/byte_hex/ /opt/anydb/alg/hash/byte_hex/
COPY --from=source alg/hash/crypto_base/ /opt/anydb/alg/hash/crypto_base/
COPY --from=source plugin/pgext/ /opt/anydb/plugin/pgext/
RUN chmod +x /usr/local/bin/install-pgext \
  && if [ "$ANYDB_PGEXT_BUILD" = "1" ]; then \
    install-pgext "$ANYDB_PGEXT_DIR"; \
  fi

# The official entrypoint executes every .sql file once, before accepting
# client connections, on a freshly initialized data directory.
COPY init/ /docker-entrypoint-initdb.d/
