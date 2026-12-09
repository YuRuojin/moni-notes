FROM rust:1-bookworm AS build
WORKDIR /app/src-tauri
COPY src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/build.rs src-tauri/tauri.conf.json ./
COPY src-tauri/src ./src
COPY src-tauri/capabilities ./capabilities
COPY src-tauri/icons ./icons
RUN cargo build --release --locked --bin moni-sync-server

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
RUN useradd --uid 65532 --user-group --no-create-home sync
COPY --from=build /app/src-tauri/target/release/moni-sync-server /usr/local/bin/moni-sync-server
RUN mkdir -p /data && chown sync:sync /data
USER sync
VOLUME ["/data"]
EXPOSE 4317
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["moni-sync-server", "--health-check"]
ENTRYPOINT ["moni-sync-server"]
CMD ["--data-dir", "/data", "--listen", "0.0.0.0:4317"]
