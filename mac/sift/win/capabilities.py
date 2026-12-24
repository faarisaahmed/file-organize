"""What differs from sift.capabilities.MAC_STATIC on Windows."""
STATIC = {
    "openWithList": False,       # Windows shows its own "Open with" dialog instead of a list in Sift (win/openwith.py)
    "quickLook": False,          # Windows has no system preview; the page's own viewer is used
    "imageLabels": False,        # needs the photo model (docs/WINDOWS-APP.md §6)
}
