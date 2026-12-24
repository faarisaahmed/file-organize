"""What is different in the shared Python tests on Windows (imported by conftest.py there and nowhere else).

- `MAC_ONLY`: tests of something that only a Mac has. Each says why, pytest prints it, nothing is left out silently. What Windows has
  in its place is tested in tests/win and tests/e2e/test_win_e2e.py.
- The organize tests build paths with `os.path` and compare them with the engine's, so they get the engine's `os` (sift.win.wos).
"""
from __future__ import annotations

import builtins
import os
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
os.environ["PYTHONPATH"] = os.pathsep.join(str(HERE / d) for d in ("", "pipeline"))      # the reader processes import the fakes

MODE = "POSIX file modes; Windows has access lists (tests/win)"
FIFO = "Windows has no named pipes in folders"
APPLE = "Apple's text reader"
TOOL = "a macOS command line tool"
MAC_ONLY = {
    "test_api_privacy.py::test_export_index": MODE,
    "test_api_privacy.py::test_places_are_told_without_opening_them": "the question macOS asks before a folder is opened; tests/win tests the Windows part",
    "test_api_userdata.py::test_export_save_writes_to_downloads": MODE,
    "test_api_userdata.py::test_snapshot_after_tag_change_is_debounced": MODE,
    "test_migrate.py::test_db_files_are_private": MODE,
    "test_downloader.py::test_redirect_to_hf_cdn_is_followed": MODE,
    "test_security.py::test_50_file_permissions": MODE,
    "test_identity_scan.py::test_walk_user_exclude_and_unlistable": MODE,
    "test_codefolders_scan.py::test_what_cannot_be_counted_is_not_zero": MODE,
    "test_codefolders_scan.py::test_globs_keep_the_spaces_of_folder_names": "Windows has no folder names that end with a space",
    "test_paths_startup.py::test_clear_tmp_empties_without_following_symlinks": MODE,
    "test_paths_startup.py::test_models_dir_is_backup_excluded": "Time Machine",
    "test_paths_startup.py::test_engine_start_clears_tmp_and_marks_models": "Time Machine",
    "test_formats_detect.py::test_symlink_and_special": FIFO,
    "test_exclusions.py::test_walk_exclusions_bundles_symlinks": FIFO,
    "test_net_fs_ffmpeg.py::test_open_regular_refuses_symlinks_and_specials": FIFO,
    "test_net_fs_ffmpeg.py::test_sendmsg_with_an_address_is_guarded": "Python has no sendmsg on Windows",
    "test_net_fs_ffmpeg.py::test_dataless_files_are_refused": "iCloud's file flag; OneDrive's is tested in tests/win",
    "test_net_fs_ffmpeg.py::test_ffmpeg_always_injects_whitelist": "FFmpeg gets an open file on Windows, no path (tests/win)",
    "test_video_text.py::test_ffmpeg_goes_through_sift_ffmpeg": "FFmpeg gets an open file on Windows, no path (tests/win)",
    "test_video_text.py::test_keyframe_gap": "makes its clip with libx264, which the LGPL FFmpeg of the Windows program lacks",
    "test_formats_extract.py::test_bsdtar_drains_stderr_while_listing": TOOL,
    "test_formats_extract.py::test_spotlight_import_shares_one_budget": TOOL,
    "test_formats_extract.py::test_dmg_marker_and_unclassifiable_image": TOOL,
    "test_formats_extract.py::test_only_a_busy_disk_image_is_tried_again": TOOL,
    "test_stages.py::test_discovery_metadata": "labels need the photo model on Windows",
    "test_stages.py::test_labels_mapping_rules": "labels of Apple's classifier; tests/py/win and the end-to-end run test TinyCLIP",
    "test_stages.py::test_labels_stage_on_real_picture": "labels of Apple's classifier; tests/py/win and the end-to-end run test TinyCLIP",
    "test_stages.py::test_labels_stage_with_fake_classifier": "labels of Apple's classifier; tests/py/win and the end-to-end run test TinyCLIP",
    "test_vision.py::test_classify_and_map_to_canonical_labels": "labels of Apple's classifier; tests/py/win and the end-to-end run test TinyCLIP",
    "test_vision.py::test_language_pick": APPLE,
    "test_formats_render.py::test_quicklook_fallback": "Quick Look; documents without an own picture keep their icon on Windows",
    "test_formats_extract.py::test_busy_disk_image_is_tried_again": TOOL,
    "test_vision.py::test_many_calls_reuse_one_handler": APPLE,
    "test_organize_volumes.py::test_volume_info_case_sensitive_uses_the_numeric_pathconf": "macOS volumes",
    "test_security.py::test_51_listens_on_loopback_only": "lsof; tests/e2e/test_win_e2e.py asks Windows",
    "test_security.py::test_52_secrets_not_in_argv": "ps; tests/e2e/test_win_e2e.py asks Windows",
}


class _Path:
    """`Path(os.path.realpath(x))` in the tests: the engine's realpath answers in Sift's form, a Path needs the native one."""

    def __new__(cls, *a):
        from sift.win import wpath
        return Path(*(wpath.native(x) if isinstance(x, str) and x.startswith("/") and x[2:3] == ":" else x for x in a))


def _open(p, *a, **kw):
    from sift.win import wpath
    return builtins.open(wpath.native(p) if isinstance(p, str) else p, *a, **kw)


def pytest_collection_modifyitems(items):
    for it in items:
        why = MAC_ONLY.get(it.nodeid.split("[")[0].rsplit("/", 1)[-1])
        if why:
            it.add_marker(pytest.mark.skip(reason=f"Mac only: {why}"))
    from sift.win import wos
    for m in list(sys.modules.values()):
        f = getattr(m, "__file__", None)
        if f and Path(f).parent in (HERE / "organize", HERE / "pipeline"):
            if m.__dict__.get("os") is os:
                m.__dict__["os"] = wos
            if m.__dict__.get("Path") is Path:
                m.__dict__["Path"] = _Path
            m.__dict__.setdefault("open", _open)
