"""Serve the launcher's current app and lazy modules of open comparison tabs."""

import os
import re
from pathlib import Path

from fastapi.staticfiles import StaticFiles


# Only the launcher can decide which index to serve. These are Vite's public
# files, not a mount of the storage folder or the prior apps' HTML pages.
CHUNK = re.compile(r"assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8,}\.(?:css|js)")
IMAGE = re.compile(r"(?:studio|hub)/[a-zA-Z0-9_-]+\.(?:jpe?g|webp|png|svg)")


class FrontendFiles(StaticFiles):
    def __init__(self, active: Path, builds: Path):
        super().__init__(directory=active, html=True)
        self._variants = [
            StaticFiles(directory=builds / name, check_dir=False)
            for name in ("baseline", "polish", "redesign", "v21", "v30")
        ]

    def lookup_path(self, path: str) -> tuple[str, os.stat_result | None]:
        found = super().lookup_path(path)
        if found[1] is not None:
            return found
        # A tab can defer opening Settings or the canvas until after the
        # launcher switches dist. Keep its exact asset names resolvable.
        if CHUNK.fullmatch(path) or IMAGE.fullmatch(path) or path == "aperture.svg":
            for variant in self._variants:
                candidate = variant.lookup_path(path)
                if candidate[1] is not None:
                    return candidate
        return found
