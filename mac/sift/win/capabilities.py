"""What differs from sift.capabilities.MAC_STATIC on Windows."""
STATIC = {
    "quickLook": False,          # Windows has no system preview; the page's own viewer is used
    "imageLabels": False,        # needs the photo model (docs/WINDOWS-APP.md §6)
}
