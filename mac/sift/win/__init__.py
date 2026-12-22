"""The Windows layer of Sift (docs/WINDOWS-APP.md). Nothing here is imported on a Mac.

    hook             installed by sift/__init__.py on Windows: swaps Mac-only modules, hands out `wos` as `os`
    wpath, wos       paths and files as the shared code expects them
    native, window, single_instance, power, places, acl, recycle     the shell
    sandbox, launcher, child                                         reader processes in an AppContainer
    vision, ppocr, textutil, msdoc                                   what macOS frameworks do on the Mac
"""
