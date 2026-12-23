FROM mwader/static-ffmpeg:6.1 AS ffmpeg

FROM python:3.11-slim-bookworm

ENV PIP_NO_CACHE_DIR=1 PYTHONUNBUFFERED=1

COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/

# git is needed by actions/checkout
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates git unzip \
 && rm -rf /var/lib/apt/lists/*

# Pinned tools. To update one, change its version and its checksum together.
#   deno       runs YouTube's player challenges for yt-dlp
#   wireproxy  exposes a WireGuard (WARP) profile as a SOCKS5 proxy
#   wgcf       creates WARP profiles
RUN set -eu; cd /tmp; \
    curl -fsSLo deno.zip https://github.com/denoland/deno/releases/download/v2.9.10/deno-x86_64-unknown-linux-gnu.zip; \
    curl -fsSLo wireproxy.tgz https://github.com/pufferffish/wireproxy/releases/download/v1.1.3/wireproxy_linux_amd64.tar.gz; \
    curl -fsSLo wgcf https://github.com/ViRb3/wgcf/releases/download/v2.3.1/wgcf_2.3.1_linux_amd64; \
    echo "8ce63c0f2940d01c56d01c24669876398f2308ace98791f0648e882e09cb2b63  deno.zip" > sums; \
    echo "e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c  wireproxy.tgz" >> sums; \
    echo "4fb7a136aa470ece11d17949c7db07b040ec9c604742dc8680bcf1889f85d0c8  wgcf" >> sums; \
    sha256sum -c sums; \
    unzip -q deno.zip -d /usr/local/bin; \
    tar -xzf wireproxy.tgz -C /usr/local/bin wireproxy; \
    install -m 755 wgcf /usr/local/bin/wgcf; \
    chmod 755 /usr/local/bin/deno /usr/local/bin/wireproxy; \
    rm -f deno.zip wireproxy.tgz wgcf sums; \
    deno --version

COPY requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt && yt-dlp --version && ffmpeg -version

WORKDIR /work
