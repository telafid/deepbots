FROM debian:bookworm-slim
ARG BOT_UID=1000
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash coreutils grep findutils gawk git python3 nodejs ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --no-log-init -u "$BOT_UID" -m bot \
 && mkdir /workspace && chown bot /workspace
USER bot
WORKDIR /workspace
CMD ["sleep","infinity"]
