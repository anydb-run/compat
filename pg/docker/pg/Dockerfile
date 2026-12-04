# Official PostgreSQL 19 reference image with anydb_pgext preinstalled.
#
# The build context is the repository root (see docker-compose.yml) so the
# image can copy the standalone pgext workspace and the shared core/int crate
# it depends on. Dockerfile.dockerignore keeps the rest of the tree out.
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

COPY docker/pg/install-pgext.sh /usr/local/bin/install-pgext
COPY plugin/pgext/ /opt/anydb/plugin/pgext/
# core/int inherits workspace.package and workspace.lints from this manifest.
COPY core/int/ /opt/anydb/core/int/
COPY Cargo.toml /opt/anydb/Cargo.toml
RUN chmod +x /usr/local/bin/install-pgext \
  && if [ "$ANYDB_PGEXT_BUILD" = "1" ]; then \
    install-pgext "$ANYDB_PGEXT_DIR"; \
  fi

# The official entrypoint executes every .sql file once, before accepting
# client connections, on a freshly initialized data directory.
COPY docker/pg/init/ /docker-entrypoint-initdb.d/
