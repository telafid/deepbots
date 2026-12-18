FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash coreutils grep findutils gawk git python3 nodejs ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -u 1000 -m bot \
 && mkdir /workspace && chown bot /workspace
USER bot
WORKDIR /workspace
CMD ["sleep","infinity"]
