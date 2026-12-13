"""Target raster sizes for free creation, before a provider's native size limits."""

RESOLUTION_EDGES = {"1K": 1024, "2K": 2048, "4K": 4096}


def requested_size(aspect_ratio: str, resolution: str) -> tuple[int, int]:
    """Fit a validated ratio to the selected long edge, rounding to the nearest pixel."""
    width, height = map(int, aspect_ratio.split(":"))
    longest = max(width, height)
    edge = RESOLUTION_EDGES[resolution]
    return (max(1, (width * edge + longest // 2) // longest),
            max(1, (height * edge + longest // 2) // longest))
