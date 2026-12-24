FROM debian:bookworm-slim
ARG VCS_REF
LABEL org.opencontainers.image.source="https://github.com/opensteadhq/edge-runtime" \
      org.opencontainers.image.revision=$VCS_REF \
      org.opencontainers.image.title="Openstead Edge Runtime"
COPY rootfs/lib/ /usr/lib/
COPY rootfs/usr/ /usr/
ENV DENO_DIR=/tmp/deno
ENTRYPOINT ["edge-runtime"]
