"""Cloudflare WARP tunnel: wireproxy exposes a WireGuard profile as a local SOCKS5 proxy for yt-dlp."""

import os
import shutil
import socket
import subprocess
import tempfile
import time
from pathlib import Path

from core.logger import log_event

# Using the IP avoids DNS lookups that can hang inside the runner.
WARP_HOST, WARP_IP = "engage.cloudflareclient.com", "162.159.192.1"


class WarpTunnel:
    """Context manager yielding a proxy URL, or None when WARP is unavailable (direct connection)."""

    def __init__(self, port: int = 40000):
        self.port = port
        self.dir = Path(tempfile.mkdtemp(prefix="trove_warp_"))
        self.proc: subprocess.Popen | None = None

    def __enter__(self) -> str | None:
        profile = os.environ.get("WARP_WG_CONF", "").strip()
        return (self._connect(profile) if profile else None) or self.renew()

    def __exit__(self, *_):
        self._stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def renew(self) -> str | None:
        """Register a new WARP identity and reconnect. Returns the proxy URL, or None on failure."""
        self._stop()
        profile = self._register()
        proxy = self._connect(profile) if profile else None
        log_event("info" if proxy else "warn", "warp:tunnel", active=bool(proxy))
        return proxy

    def _register(self) -> str:
        if not shutil.which("wgcf"):
            return ""
        workdir = tempfile.mkdtemp(dir=self.dir)
        try:
            for args in (["register", "--accept-tos"], ["generate"]):
                subprocess.run(["wgcf", *args], cwd=workdir, capture_output=True, check=True, timeout=30)
            return (Path(workdir) / "wgcf-profile.conf").read_text()
        except (subprocess.SubprocessError, OSError) as err:
            log_event("warn", "warp:register", error=str(err))
            return ""

    def _connect(self, profile: str) -> str | None:
        if not shutil.which("wireproxy"):
            return None
        self._stop()
        wg_conf, proxy_conf = self.dir / "wg.conf", self.dir / "wireproxy.conf"
        wg_conf.touch(mode=0o600)
        wg_conf.write_text(profile.replace(WARP_HOST, WARP_IP))
        proxy_conf.write_text(f"WGConfig = {wg_conf}\n\n[Socks5]\nBindAddress = 127.0.0.1:{self.port}\n")
        self.proc = subprocess.Popen(
            ["wireproxy", "-s", "-c", str(proxy_conf)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        if self._port_open() and self._reaches_youtube():
            return f"socks5://127.0.0.1:{self.port}"
        self._stop()
        return None

    def _port_open(self) -> bool:
        for _ in range(50):
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.1).close()
                return True
            except OSError:
                time.sleep(0.1)
        return False

    def _reaches_youtube(self) -> bool:
        proc = subprocess.run(
            [
                "curl",
                "-s",
                "-o",
                "/dev/null",
                "-w",
                "%{http_code}",
                "--max-time",
                "8",
                "-x",
                f"socks5h://127.0.0.1:{self.port}",
                "https://www.youtube.com/generate_204",
            ],
            capture_output=True,
            text=True,
        )
        return proc.stdout.strip() in ("200", "204")

    def _stop(self) -> None:
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.proc.kill()
            self.proc = None
